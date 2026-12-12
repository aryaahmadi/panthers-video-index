/*!
 * PanthersSiteIndex — data rules for the site search (KIND "site"): parsing the site's news / podcast feeds,
 * roster, coaches, Hall of Honor and menus, the host allowlist for every link it shows, normalising the two
 * published files, and matching the "Go to" rows. No DOM, no dependencies beyond PanthersVideoIndex
 * (src/index-normalize.js) and PanthersPhotoIndex (src/photo-index.js).
 *
 * Browser: window.PanthersSiteIndex   Node: module.exports
 *
 *   feedUrl(section, skip, count)  section "stories" | "audio" -> "/api/lazy/load?json=..." (count <= FEED_MAX)
 *   parseCards(html, section)      -> [{ slug, title, date, thumb, desc }]      (one feed page)
 *   parseRoster(html)              -> { players: [{ slug, title, num, pos, college, status }], active: bool }
 *   parseCoaches(html)             -> [{ slug, title, role }]
 *   parseHallOfHonor(html)         -> [{ slug, title, year }]
 *   parseMenus(html)               -> [{ url, title }]   header / footer links on allowed hosts, in page order
 *   parseArticlePeople(html)       -> [name]   the players / coaches an article's text links to their roster pages
 *   parsePageMeta(html)            -> { thumb: "upload/<id>" | "", descs: [...] }   a page's share image, descriptions
 *   parseSitemap(xml)              -> [url]   the sitemap's www.panthers.com pages
 *   foundSkip(url, season)         -> why a sitemap page is no found page, or ""
 *   parseFoundPage(html, url)      -> { title, aliases, thumb, img, descs, skip }   a found page's name and card
 *   pageDesc(descs, common, season) -> the description its card shows, or ""
 *   allowedUrl(u)                  -> canonical https URL on an allowed host (see ALLOWED), or ""
 *   normalizeGoto(json)            -> { entries: [{ type, title, url, aliases, sub, order }], quick: [entry],
 *                                       synonyms: [[...]] }
 *   normalizeArchive(json)         -> { stories: [item], audio: [item] }  items in the engine's shape
 *   gotoMatcher(entries, PVS, opts) -> function (query) -> up to 3 entries
 *   personFactor(item, name, now)  -> how much an item about a person gains for a query naming him (by its age)
 *
 * The published files (written by tools/build-site-index.js, hourly in the index repo):
 *   site-goto.json  { version: 1, generated, pages: [{ url, title, aliases, related?, thumb?, desc? }], players: [...],
 *                     coaches: [...], legends: [...], quick: [page url], synonyms: [[...]],
 *                     found: [{ url, title, aliases, thumb?, desc?, seen? }] (the sitemap's other pages: those new to
 *                     it newest first, with the day each appeared, then the rest),
 *                     pageReads: { urlKey: { at, thumb?, descs? } } (the builder's own; the widget ignores it) }
 *   site.json       { version: 1, generated, fullAt, stories: [{ slug, title, date, thumb, desc, people? }], audio: [...],
 *                     sitemap: { base, seen: { path: date }, reads: { path: {...} } } (the builder's own) }
 *                   people: the names an item's text links (absent until the builder has read its page)
 *
 * Every link the widget renders is built here: pages must pass allowedUrl (an allowlist in this code, never in
 * the data, so the data cannot point a "Go to" row anywhere else); stories, podcasts, players, coaches and
 * legends are slugs under the fixed panthers.com origin; thumbnails go through PanthersVideoIndex.thumbUrl.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./index-normalize.js"), require("./photo-index.js"));
  } else {
    root.PanthersSiteIndex = factory(root.PanthersVideoIndex, root.PanthersPhotoIndex);
  }
}(typeof window !== "undefined" ? window : this, function (PVI, PPI) {
  "use strict";

  var ORIGIN = "https://www.panthers.com";
  var THUMB_BASE = "https://static.clubs.nfl.com/image/";
  var FEED_MAX = 100;              // the feed silently returns 25 items for any Count above 100 (as for galleries)
  var DESC_MAX = 300;              // podcast summaries run to ~520 characters; stories to ~280
  var TITLE_MAX = 160;
  var GOTO_SHOWN = 3;
  var SECTIONS = {
    stories: { type: "stories", path: "/news/" },
    audio: { type: "audios", path: "/audio/" }
  };

  // Hosts a "Go to" page may link to, each with the path its URLs must start with. Everything else is dropped,
  // whatever the data says: the menus also link to 31 other clubs, social sites, affiliate and tracking links.
  var ALLOWED = {
    "www.panthers.com": "/",
    "www.bankofamericastadium.com": "/",
    "shop.panthers.com": "/",
    "am.ticketmaster.com": "/panthers/",
    "lostandfoundreport.com": "/bankofamericastadium"
  };

  var RE_TAG = /<[^>]*>/g;
  var RE_SLUG = /^[a-z0-9][a-z0-9-]*$/;
  var RE_CARD = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  var RE_HREF = /\bhref="([^"]*)"/;
  var RE_TITLE_ATTR = /\btitle="([^"]*)"/;
  var RE_CARD_TITLE = /class="[^"]*__title[^"]*"[^>]*>([\s\S]*?)<\/h\d>/;
  var RE_CARD_DATE_EL = /class="[^"]*__date[^"]*"[^>]*>([\s\S]*?)<\/p>/;
  var RE_CARD_SUMMARY = /class="[^"]*__summary[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div)>/;
  var RE_CLOUDINARY = new RegExp("https://static\\.clubs\\.nfl\\.com/image/(?:upload|private)/[^\"'\\s,]*?/panthers/[A-Za-z0-9_-]+", "i");

  function str(s) { return s == null ? "" : String(s); }

  function htmlText(s) {
    return PVI.cleanText(PVI.decodeHtml(str(s).replace(RE_TAG, " ")));
  }

  function truncate(s, max) {
    if (s.length <= max) return s;
    var cut = s.slice(0, max - 1), sp = cut.lastIndexOf(" ");
    if (sp > max / 2) cut = cut.slice(0, sp);
    return cut.replace(/[ ,;:.\-\u2013\u2014]+$/, "") + "\u2026";
  }

  // "TICKETS" -> "Tickets", "PSL Hub" stays. Menu labels are often all caps.
  function labelCase(s) {
    s = PVI.cleanText(s);
    if (s !== s.toUpperCase() || !/[A-Z]{2}/.test(s)) return s;
    return s.toLowerCase().replace(/(^|[\s\-&\/])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); });
  }

  // ── URLs ──────────────────────────────────────────────────────────────────────────────────────
  // https, host on ALLOWED and under its path, no query, no hash. A trailing slash is kept as given: panthers.com
  // serves some pages at "/x/" (and redirects "/x") and others at "/x" (and redirects "/x/"), so only the source
  // knows which; urlKey() compares URLs without it.
  function allowedUrl(u, base) {
    if (typeof u !== "string" || !u.trim()) return "";
    var x;
    try { x = new URL(u.trim(), base || ORIGIN + "/"); } catch (e) { return ""; }
    if (x.protocol !== "https:" || x.username || x.password || x.port) return "";
    var host = x.hostname.toLowerCase(), need = ALLOWED[host];
    if (!need) return "";
    var p = (x.pathname || "/").replace(/\/{2,}/g, "/");
    var bare = p.replace(/\/+$/, "") || "/", root = need.replace(/\/+$/, "");   // root "" for "/": the whole host
    if (root && bare !== root && bare.indexOf(root + "/") !== 0) return "";
    return "https://" + host + p;
  }

  // Same page, whatever the trailing slash: "https://www.panthers.com/tickets" and ".../tickets/" are one key.
  function urlKey(u) { return String(u).replace(/\/+$/, ""); }

  function slugOk(s) { return typeof s === "string" && s.length <= 200 && RE_SLUG.test(s); }

  function sectionOf(name) {
    var s = SECTIONS[name];
    if (!s) throw new Error("unknown section " + name);
    return s;
  }

  // The module config the site's lazyloadmore.js sends for an untagged list ("stories" = news, "audios" = podcasts).
  function feedUrl(section, skip, count) {
    var s = sectionOf(section);
    count = Math.max(1, Math.min(FEED_MAX, count | 0 || FEED_MAX));
    var cfg = {
      Name: "EditorialList",
      Module: {
        View: "Card async", ShowDate: true, HideDescription: false, MoreLink: "#load-more",
        ExtraClass: "d3-is-lazy-load-more", Selection: null, Type: s.type, Tags: null,
        Skip: Math.max(0, skip | 0), Count: count
      }
    };
    return "/api/lazy/load?json=" + encodeURIComponent(JSON.stringify(cfg));
  }

  // Slug of a /news/<slug> or /audio/<slug> link on panthers.com, or "".
  function slugIn(href, path) {
    var abs = PVI.httpUrl(PVI.decodeHtml(href), ORIGIN + "/");
    if (!abs || abs.indexOf(ORIGIN + path) !== 0) return "";
    var rest = abs.slice((ORIGIN + path).length).split(/[?#]/)[0].replace(/\/+$/, "");
    return slugOk(rest) ? rest : "";
  }

  // ── Feed cards ──────────────────────────────────────────────────────────────────────────────────
  // One feed page (the HTML /api/lazy/load returns). A card whose link is not in the section, or that has no
  // title, is skipped; garbage input returns [].
  function parseCards(html, section) {
    var s = sectionOf(section), out = [], seen = {};
    if (typeof html !== "string" || html.indexOf("<a") === -1) return out;
    RE_CARD.lastIndex = 0;
    var m;
    while ((m = RE_CARD.exec(html))) {
      var attrs = m[1], body = m[2];
      var href = RE_HREF.exec(attrs);
      if (!href) continue;
      var slug = slugIn(href[1], s.path);
      if (!slug || seen[slug]) continue;
      var tm = RE_CARD_TITLE.exec(body), ta = RE_TITLE_ATTR.exec(attrs);
      // cleanText, not cleanTitle: that one drops a leading "Video ", right for videos.json, wrong for a news title.
      var title = truncate(PVI.cleanText(tm ? htmlText(tm[1]) : (ta ? PVI.decodeHtml(ta[1]) : "")), TITLE_MAX);
      if (!title) continue;
      seen[slug] = true;
      var e = { slug: slug, title: title };
      var dm = RE_CARD_DATE_EL.exec(body);
      var date = dm ? PPI.cardDate(htmlText(dm[1])) : "";
      if (date) e.date = date;
      var im = RE_CLOUDINARY.exec(body);
      var thumb = im ? PVI.sitemapThumb(im[0]) : "";
      if (thumb) e.thumb = thumb;
      var sm = RE_CARD_SUMMARY.exec(body);
      var desc = sm ? truncate(htmlText(sm[1]), DESC_MAX) : "";
      if (desc) e.desc = desc;
      out.push(e);
    }
    return out;
  }

  // ── Roster, coaches, Hall of Honor ──────────────────────────────────────────────────────────────
  var RE_ROSTER_PART = /<caption[^>]*>([\s\S]*?)<\/caption>|<h[2-4][^>]*>([\s\S]*?)<\/h[2-4]>|<tr[^>]*>([\s\S]*?)<\/tr>/g;
  var RE_TD = /<td[^>]*>([\s\S]*?)<\/td>/g;
  var RE_PLAYER_HREF = /href="\/team\/players-roster\/([a-z0-9-]+)\/?"/;
  var STATUSES = { "active": "Active", "reserve/injured": "Injured Reserve", "reserve/physically unable to perform": "PUP",
                   "practice squad": "Practice Squad", "reserve/non-football injury": "NFI", "reserve/suspended": "Suspended" };

  // The roster page's tables: Player, #, Pos, HT, WT, Age, Exp, College, under "Active", "Reserve/Injured", ...
  function parseRoster(html) {
    var players = [], seen = {}, status = "", active = false;
    if (typeof html !== "string") return { players: players, active: false };
    RE_ROSTER_PART.lastIndex = 0;
    var m;
    while ((m = RE_ROSTER_PART.exec(html))) {
      if (m[1] != null || m[2] != null) {
        var h = htmlText(m[1] != null ? m[1] : m[2]).toLowerCase();
        if (STATUSES[h]) { status = STATUSES[h]; if (h === "active") active = true; }
        continue;
      }
      var row = m[3], ph = RE_PLAYER_HREF.exec(row);
      if (!ph || seen[ph[1]] || !slugOk(ph[1])) continue;
      var cells = [], c;
      RE_TD.lastIndex = 0;
      while ((c = RE_TD.exec(row))) cells.push(htmlText(c[1]));
      var name = cells[0] || "";
      if (!name || name.length > 60) continue;
      seen[ph[1]] = true;
      var p = { slug: ph[1], title: name };
      if (/^\d{1,2}$/.test(cells[1] || "")) p.num = +cells[1];
      if (/^[A-Z]{1,4}$/.test(cells[2] || "")) p.pos = cells[2];
      if (cells[7] && cells[7].length <= 60) p.college = cells[7];
      if (status) p.status = status;
      players.push(p);
    }
    return { players: players, active: active };
  }

  var RE_PERSON_LINK = /<a\b[^>]*href="\/team\/(coaches-roster|hall-of-honor)\/([a-z0-9-]+)\/?"[^>]*>([\s\S]*?)<\/a>/g;

  function personLinks(html, which) {
    var out = [];
    if (typeof html !== "string") return out;
    RE_PERSON_LINK.lastIndex = 0;
    var m;
    while ((m = RE_PERSON_LINK.exec(html))) if (m[1] === which && slugOk(m[2]) && m[2] !== "index") out.push({ slug: m[2], text: htmlText(m[3]) });
    return out;
  }

  function titleFromSlug(slug) {
    return slug.split("-").map(function (w) { return w ? w.charAt(0).toUpperCase() + w.slice(1) : w; }).join(" ");
  }

  // Coaching staff page: one card (div.d3-o-media-object) per coach, holding the name (h3 ...__title), the role
  // (h5 ...__roofline) and a link to /team/coaches-roster/<slug> - wrapped round them on a headshot card, after
  // them ("Profile") on the head coach's featured card. A card without a title falls back to the slug's words.
  var RE_COACH_CARD = /<div class="d3-o-media-object[\s"]/g;
  var RE_COACH_HREF = /href="\/team\/coaches-roster\/([a-z0-9-]+)\/?"/;
  var RE_CARD_H3 = /class="[^"]*__title[^"]*"[^>]*>([\s\S]*?)<\/h\d>/;
  var RE_CARD_ROOF = /class="[^"]*__roofline[^"]*"[^>]*>([\s\S]*?)<\/h\d>/;

  function parseCoaches(html) {
    var out = [], seen = {}, starts = [], m;
    if (typeof html !== "string") return out;
    RE_COACH_CARD.lastIndex = 0;
    while ((m = RE_COACH_CARD.exec(html))) starts.push(m.index);
    for (var i = 0; i < starts.length; i++) {
      var card = html.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : html.length);
      var h = RE_COACH_HREF.exec(card);
      if (!h || !slugOk(h[1]) || h[1] === "index" || seen[h[1]]) continue;
      var tm = RE_CARD_H3.exec(card), rm = RE_CARD_ROOF.exec(card);
      var title = tm ? htmlText(tm[1]) : titleFromSlug(h[1].replace(/-\d+$/, ""));
      if (!title || title.length > 60) continue;
      seen[h[1]] = true;
      var e = { slug: h[1], title: title }, role = rm ? htmlText(rm[1]) : "";
      if (role && role.length <= 80) e.role = role;
      out.push(e);
    }
    return out;
  }

  // Hall of Honor page: "<a href=/team/hall-of-honor/steve-smith-sr>Steve Smith, Sr. (2019)</a>".
  function parseHallOfHonor(html) {
    var out = [], seen = {};
    personLinks(html, "hall-of-honor").forEach(function (l) {
      if (seen[l.slug]) return;
      var m = /^(.*?)\s*\((\d{4})\)\s*$/.exec(l.text);
      var title = PVI.cleanText(m ? m[1] : l.text);
      if (!title || title.length > 60) return;
      seen[l.slug] = true;
      var e = { slug: l.slug, title: title };
      if (m) e.year = +m[2];
      out.push(e);
    });
    return out;
  }

  // ── Menus ───────────────────────────────────────────────────────────────────────────────────────
  var RE_A = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  var RE_LINK_NAME = /\bdata-link_name="([^"]*)"/;
  var SKIP_LABELS = { "nav logo": 1, "carolina panthers": 1, "panthers": 1, "": 1 };

  // Links inside the page's <header> and <footer> (the site's menus), on allowed hosts, labelled by the menu
  // text. The homepage itself and duplicates are dropped; the first label of a URL wins.
  function parseMenus(html) {
    var out = [], seen = {};
    if (typeof html !== "string") return out;
    var parts = [], re = /<(header|footer)\b[^>]*>([\s\S]*?)<\/\1>/g, m;
    while ((m = re.exec(html))) parts.push(m[2]);
    parts.forEach(function (part) {
      RE_A.lastIndex = 0;
      var a;
      while ((a = RE_A.exec(part))) {
        var href = RE_HREF.exec(a[1]);
        if (!href) continue;
        var url = allowedUrl(PVI.decodeHtml(href[1]));
        if (!url || urlKey(url) === ORIGIN || seen[urlKey(url)]) continue;
        var ln = RE_LINK_NAME.exec(a[1]), ta = RE_TITLE_ATTR.exec(a[1]);
        var label = labelCase(htmlText(ln ? ln[1] : (ta ? ta[1] : a[2])));
        if (SKIP_LABELS[label.toLowerCase()] || label.length > 60) continue;
        seen[urlKey(url)] = true;
        out.push({ url: url, title: label });
      }
    });
    return out;
  }

  // ── A page's own card: its share image and description ──────────────────────────────────────────
  // From the page's <meta> tags (either attribute order): og:image (else twitter:image), as "upload/<id>" when it is
  // on the club's image host and "" otherwise; and the descriptions it gives, og:description first, cleaned,
  // non-empty and distinct. Which description a card shows is pageDesc's call (it needs every page's).
  // A tag ends at the first ">" outside quotes; attributes are read one by one (quoted either way, or bare), so a
  // value holding ">", "name=" or the other quote cannot be mistaken for another attribute.
  var RE_META = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  var RE_ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  var PAGE_DESC_MIN_WORDS = 8;

  // A tag's attributes, by lower-case name (the first of a repeated one wins). `from` skips the tag's name.
  function tagAttrs(tag, from) {
    var attrs = {}, a;
    RE_ATTR.lastIndex = from;
    while ((a = RE_ATTR.exec(tag))) {
      var name = a[1].toLowerCase();
      if (!(name in attrs)) attrs[name] = a[2] != null ? a[2] : a[3] != null ? a[3] : a[4] != null ? a[4] : "";
    }
    return attrs;
  }

  // The <head>'s <meta> tags: property or name (lower case) -> content (cleaned); the first of each wins.
  function metaTags(html) {
    var found = {};
    if (typeof html !== "string") return found;
    var end = html.search(/<\/head>/i), head = end === -1 ? html : html.slice(0, end), m;
    RE_META.lastIndex = 0;
    while ((m = RE_META.exec(head))) {
      var attrs = tagAttrs(m[0], 5);   // after "<meta"
      var key = (attrs.property || attrs.name || "").toLowerCase();
      if (key && "content" in attrs && !(key in found)) found[key] = PVI.cleanText(PVI.decodeHtml(attrs.content));
    }
    return found;
  }

  // "upload/<id>" for an image on the club's image host, else "".
  function imageThumb(u) {
    var thumb = u ? PVI.sitemapThumb(u) : "";
    return (/^(?:upload|private)\/[A-Za-z0-9_-]+$/).test(thumb) ? thumb : "";
  }

  function parsePageMeta(html) {
    var found = metaTags(html);
    var thumb = imageThumb(found["og:image"] || found["og:image:url"] || found["twitter:image"] || found["twitter:image:src"] || "");
    var descs = [];
    [found["og:description"], found["description"]].forEach(function (d) {
      var t = d ? truncate(d, DESC_MAX) : "";
      if (t && descs.indexOf(t) === -1) descs.push(t);
    });
    return { thumb: thumb, descs: descs };
  }

  // ── Pages found in the site's sitemap ─────────────────────────────────────────────────────────
  // panthers.com lists its standalone pages (event pages such as /treelighting2026, promotions, programmes) in
  // /sitemap.xml with no dates. A page there that is not a curated or menu page, passes foundSkip, and whose own text
  // gives it a name (parseFoundPage) that names no past season (namesPastSeason) is published in site-goto.json
  // "found": those that appeared after the builder's first read of the sitemap first, newest first, then the pages it
  // held before ("/community/honeywell-community-innovators"). gotoMatcher matches them by name, or by a word of their
  // name that few Go-to entries share. The rules live here so tests and the builder share them.
  var FOUND_MAX = 300;             // found pages published and read by the widget (~170 in December 2026)
  // Sections the search already covers, or that hold no page worth finding: game centers (the schedule links them),
  // the site's own forms (password-protected), the retired stadium site.
  // Partner guest pages (/partnership/: trips, prize pages, RSVPs) and Hall of Fame guests' pages (/legends/) are for
  // invited people, never the public.
  var RE_FOUND_COVERED = /^\/(?:news|audio|video|videos|photos|search|sitemap|rss|forms|stadium_old|partnership|legends)(?:\/|$)|^\/team\/(?:players-roster|coaches-roster|hall-of-honor)(?:\/|$)|^\/gameday\/20\d\d(?:\/|$)/;
  // Pages for a few invited people or staff, or that only collect answers: RSVPs, surveys, feedback, thank-you,
  // intake, password, form, invite and redemption pages ("fanfestrsvp_browns", "suite-survey-saints",
  // "psl-owners-thank-you", "diversity-inclusion-staff-form"). The words in the second group count only as whole
  // words of the address; words that also name fans' pages ("staff", "private", "vip", "request", "application")
  // are left to the page's own test (parseFoundPage: a page that is only a form).
  var RE_FOUND_PRIVATE = new RegExp("rsvp|survey|feedback|thank[-_]?you|intake|password|(?:^|[\\/_-])(?:thanks|test|testing|staging|" +
    "forms?|submissions?|appointments?|nominations?|internal|employees?|invite[sd]?|invitation|accom+odations?|" +
    "redeem|redemption)(?=$|[\\/_-])");
  // A copy of another page: in German ("index-de", always), for the app ("action-pack-mobile"), an A/B or numbered
  // copy ("psls-ab", "front-office-roster_1"). Given the sitemap's paths (foundSkip's `has`), an app, A/B or numbered
  // address is a copy only when the page it copies is listed ("/mobile-app" copies no "/mobile": a page of its own);
  // without them, an app ending of the address's last part is taken for a copy.
  var RE_FOUND_COPY = /^(.+?)[_-](mobile|app|de|ab|copy|old|new|v\d|\d{1,2})$/;
  // The page a form shows once it is sent, under the form's own page ("/pro-bowl/vote/success"): never a page to
  // search for. Only as the last part of an address below another page, so "/community/success-stories" stays.
  var RE_FOUND_DONE = /^\/.+\/(?:success|successful|confirm|confirmation|confirmed|submitted|complete|completed|done)$/;
  var RE_YEAR = /(?:^|[^0-9])(20\d\d)(?![0-9])/g;

  // The sitemap's URLs on www.panthers.com, in its order, each once (by urlKey).
  function parseSitemap(xml) {
    var out = [], seen = {}, re = /<loc>\s*([\s\S]*?)\s*<\/loc>/g, m;
    if (typeof xml !== "string") return out;
    while ((m = re.exec(xml)) && out.length < 20000) {
      var url = allowedUrl(PVI.decodeHtml(m[1]).trim());
      if (!url || url.indexOf(ORIGIN + "/") !== 0 || seen[urlKey(url)]) continue;
      seen[urlKey(url)] = true;
      out.push(url);
    }
    return out;
  }

  function copyOf(path, has) {
    var parts = path.split("/");
    for (var i = parts.length - 1; i >= 1; i--) {
      var m = RE_FOUND_COPY.exec(parts[i]);
      if (!m) continue;
      if (m[2] === "de" && i === parts.length - 1) return true;
      if (!has) { if (i === parts.length - 1 && (m[2] === "mobile" || m[2] === "app")) return true; continue; }
      var parent = parts.slice(0, i).join("/");
      if (has(m[1] === "index" ? parent || "/" : parent + "/" + m[1])) return true;
    }
    return false;
  }

  // Why a sitemap URL is not a found page ("" when it may be one): another host, the home page, a section the
  // search covers already, a past season's page (a year before `season` in its address), a page for invited people
  // or staff or that only collects answers, or a copy of another page. has(path): whether the sitemap lists a path
  // (lower case, no trailing slash), for copies.
  function foundSkip(url, season, has) {
    var u = allowedUrl(str(url));
    if (!u || u.indexOf(ORIGIN + "/") !== 0) return "not on www.panthers.com";
    var path = urlKey(u.slice(ORIGIN.length)).toLowerCase();
    if (!path) return "home page";
    if (RE_FOUND_COVERED.test(path)) return "section the search covers or skips";
    var y;
    RE_YEAR.lastIndex = 0;
    while ((y = RE_YEAR.exec(path))) if (+y[1] < season) return "past season (" + y[1] + ")";
    if (RE_FOUND_PRIVATE.test(path)) return "RSVP, survey, form or invited guests' page";
    if (RE_FOUND_DONE.test(path)) return "a form's confirmation page";
    if (copyOf(path, typeof has === "function" ? has : null)) return "copy of another page";
    return "";
  }

  // Site-wide names a title may be, or end with ("... | Carolina Panthers - Panthers.com"): no name of this page.
  var RE_TITLE_SUFFIX = /\s*[|–—-]\s*(?:the official site of the )?(?:carolina panthers|panthers(?:\.com)?)(?:\s*[|–—-]\s*panthers(?:\.com)?)?\.?\s*$/i;
  var GENERIC_TITLES = { "": 1, "carolina panthers": 1, "panthers": 1, "panthers.com": 1, "home": 1, "protected page": 1,
                         "the official site of the carolina panthers": 1 };
  var SMALL_WORDS = { a: 1, an: 1, and: 1, at: 1, by: 1, "for": 1, "in": 1, of: 1, on: 1, or: 1, the: 1, to: 1, vs: 1, "with": 1 };

  function pageTitle(s) {
    var t = htmlText(s), prev;
    do { prev = t; t = t.replace(RE_TITLE_SUFFIX, ""); } while (t !== prev && t);
    return GENERIC_TITLES[t.toLowerCase()] ? "" : t;
  }

  function letters(s) { return str(s).toLowerCase().replace(/[^a-z0-9]+/g, ""); }

  // The words of a page's address (its last part), without a year: "treelighting2026" -> ["treelighting"],
  // "2026-fan-fest" -> ["fan", "fest"]; year: the year it named, or "".
  function slugWords(url) {
    var path = urlKey(str(url).slice(ORIGIN.length)), last = path.slice(path.lastIndexOf("/") + 1).toLowerCase(), year = "";
    var w = last.split(/[-_]+/).map(function (part) {
      return part.replace(/^(20\d\d)(?=[a-z])|(?:^|([a-z]))(20\d\d)$/, function (m, a, b, c) { year = year || a || c; return b || ""; });
    }).filter(function (part) { return (/^[a-z0-9]+$/).test(part); });
    return { words: w, year: year };
  }

  // The run of a text's words that spells `joined` ("tree", "lighting" for "treelighting"), as the text writes it.
  function spelledIn(text, joined) {
    var parts = str(text).split(/([^A-Za-z0-9]+)/), wordsAt = [];
    for (var i = 0; i < parts.length; i += 2) if (parts[i]) wordsAt.push(i);
    for (var s = 0; s < wordsAt.length; s++) {
      var acc = "";
      for (var e = s; e < wordsAt.length && acc.length < joined.length; e++) {
        acc += parts[wordsAt[e]].toLowerCase();
        if (joined.indexOf(acc) !== 0) break;
        if (acc === joined) return parts.slice(wordsAt[s], wordsAt[e] + 1).join("");
      }
    }
    return "";
  }

  // Whether a text shares a word of 4+ letters (not a site-wide one) with a page's address: a heading lower down a
  // page ("Maema Njongmeta" on /heritage-helmet) or a short paragraph ("The Coin Toss") names it only then.
  function agreesWith(text, joined) {
    if (!joined) return true;
    return str(text).toLowerCase().split(/[^a-z0-9]+/).some(function (w) {
      return w.length >= 4 && !GENERIC[w] && !GENERIC[w.replace(/s$/, "")] && joined.indexOf(w) !== -1;
    });
  }

  function titleCase(w) {
    return w.map(function (x, i) { return i && SMALL_WORDS[x] ? x : x.charAt(0).toUpperCase() + x.slice(1); }).join(" ");
  }

  // A found page's name and card, from its own HTML: { title, aliases, thumb, img, descs, skip }.
  //   title   the first that names this page in at most SUBJECT_MAX characters: its share title (og:title), its
  //           <title>, a heading in <main>, the words of its address as its text writes them ("Tree Lighting" for
  //           /treelighting2026), a short first paragraph, its first image's alt text, its address's words.
  //           Site-wide titles ("Carolina Panthers") and their suffixes do not count.
  //   aliases the address's words as a name ("tree lighting", and "tree lighting 2026" when it names the year),
  //           or its one word of 4+ letters ("credentials").
  //   thumb   its share image; img the first image in <main> (for when the share image is the site's logo).
  //   descs   its paragraphs of 8+ words that are not its headings, then its meta descriptions (pageDesc picks).
  //   skip    why it is no page to find: "noindex", "password-protected", "no name" ("" otherwise).
  var IMG_ATTRS = ["src", "data-src", "srcset", "data-srcset"];
  var RE_FORM_FRAME = new RegExp("<iframe\\b[^>]*\\b(?:data-)?src\\s*=\\s*[\"']?[^\"'\\s>]*(?:formstack\\.com|jotform\\.|" +
    "docs\\.google\\.com/forms|forms\\.gle|forms\\.office\\.com|forms\\.microsoft\\.com|typeform\\.com|surveymonkey\\.|" +
    "cognitoforms\\.com|wufoo\\.com|hsforms\\.|smartsheet\\.com/b/form)", "i");
  // Text only invited guests are meant to read: a friends & family code, an invitation-only event, a prize to claim.
  var RE_GUESTS_TEXT = /\bfriends (?:&|and) family (?:codes?|tickets?|presale|seating|section|suite|pricing)\b|\binvit(?:ation|e)[- ]only\b|\bcongratulations[!,.]?\s+you(?:['\u2019]ve| have)? won\b/i;

  function parseFoundPage(html, url) {
    var out = { title: "", aliases: [], thumb: "", img: "", descs: [], skip: "" };
    if (typeof html !== "string") { out.skip = "no name"; return out; }
    var meta = metaTags(html);
    if (/\bnoindex\b/i.test(meta.robots || "")) { out.skip = "noindex"; return out; }
    var a = html.search(/<main\b/i), b = a === -1 ? -1 : html.indexOf("</main>", a);
    var main = a === -1 ? "" : html.slice(a, b === -1 ? html.length : b)
      .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ");
    if (/<input\b[^>]*\btype\s*=\s*["']?password/i.test(main)) { out.skip = "password-protected"; return out; }
    var heads = [], top = [], paras = [], m, re = /<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    while ((m = re.exec(main)) && heads.length < 12) {
      var h = htmlText(m[2]);
      if (!h) continue;
      heads.push(h);
      if (m[1] === "1") top.push(h);
    }
    re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    while ((m = re.exec(main)) && paras.length < 12) { var p = htmlText(m[1]); if (p) paras.push(p); }
    if (heads.some(function (x) { return x.toLowerCase() === "protected page"; })) { out.skip = "password-protected"; return out; }
    // A page that is only a form (an embedded Formstack, Google, Microsoft... form, or a <form>) with no paragraph of
    // its own of PAGE_DESC_MIN_WORDS words: a sign-up for staff, partners or invited guests ("Diversity & Inclusion
    // Staff Lunch Mixer"). A page that says something and also has a form is a page.
    var prose = paras.some(function (x) { return x.split(" ").length >= PAGE_DESC_MIN_WORDS; });
    if (!prose && (RE_FORM_FRAME.test(main) || /<form\b/i.test(main))) { out.skip = "only a form"; return out; }
    if (RE_GUESTS_TEXT.test(htmlText(main))) { out.skip = "for invited guests"; return out; }
    // The first image in <main> on the club's image host: an <img> or a <picture>'s <source>, whose address is often
    // only in data-srcset / data-src until the page's script loads it. alt: the first <img>'s.
    var imgAttrs = null, tags = /<(img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    while ((m = tags.exec(main))) {
      var at = tagAttrs(m[0], m[1].length + 1);
      if (!imgAttrs && m[1].toLowerCase() === "img") imgAttrs = at;
      for (var k = 0; !out.img && k < IMG_ATTRS.length; k++) {
        out.img = imageThumb(PVI.decodeHtml(str(at[IMG_ATTRS[k]])).split(",")[0].trim().split(/\s+/)[0]);
      }
      if (out.img && imgAttrs) break;
    }
    out.thumb = imageThumb(meta["og:image"] || meta["og:image:url"] || meta["twitter:image"] || "");
    var alt = htmlText((imgAttrs || {}).alt || "");
    // An alt text that is a file name ("Email_Header_16x3", "Wk9_FitzGameWinnerSwipe_Headder (3)") names nothing.
    if (/_|\d{2,}x\d|\.(?:jpe?g|png|gif|webp)\b|^\S+$/i.test(alt)) alt = "";

    var docTitle = htmlText((/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "");
    var sw = slugWords(url), joined = sw.words.join(""), text = [meta["og:title"], docTitle].concat(heads, paras.slice(0, 6), [alt]).join(" • ");
    var spelled = joined.length >= 4 ? spelledIn(text, joined) : "";
    var slugName = spelled || (sw.words.length >= 2 && sw.words.every(function (w) { return w.length >= 2; }) ? titleCase(sw.words) : "");
    var agrees = function (t) { return agreesWith(t, joined); };
    var shortPara = paras.slice(0, 6).filter(function (x) { return x.split(" ").length >= 2 && !/[.!?:]$/.test(x) && agrees(x); })[0] || "";
    // The page's own titles first; an h1 next; then its address's words as its text spells them; then other
    // headings, a short paragraph or the image's alt text that agree with the address; last its address's words.
    var tries = [pageTitle(meta["og:title"] || ""), pageTitle(docTitle)]
      .concat(top.slice(0, 2).map(pageTitle), [spelled], heads.slice(0, 6).filter(agrees).map(pageTitle),
              [pageTitle(shortPara), agrees(alt) ? alt : "", slugName]);
    out.title = tries.filter(function (t) { return t && t.length <= SUBJECT_MAX; })[0] || "";
    if (!out.title) { out.skip = "no name"; return out; }
    // Named only by its address, with no text or image of its own: an empty page ("/rover-2026/tmac-minicamp-feature").
    if (out.title === slugName && !spelled && !out.img && htmlText(main).length < 40) { out.skip = "empty page"; return out; }

    var names = [];
    if (slugName) names.push(slugName.toLowerCase());
    else if (sw.words.length === 1 && /^[a-z]{4,}$/.test(sw.words[0])) names.push(sw.words[0]);
    if (names.length && sw.year) names.push(names[0] + " " + sw.year);
    out.aliases = names.filter(function (n) { return n !== out.title.toLowerCase() && n.length <= ALIAS_MAX; });

    var headSet = {};
    heads.forEach(function (x) { headSet[x.toLowerCase()] = 1; });
    paras.concat([meta["og:description"], meta.description]).forEach(function (d) {
      var t = d ? truncate(PVI.cleanText(d), DESC_MAX) : "";
      if (!t || headSet[t.toLowerCase()] || t.toLowerCase() === out.title.toLowerCase()) return;
      if (t.split(" ").length >= PAGE_DESC_MIN_WORDS && out.descs.indexOf(t) === -1 && out.descs.length < 4) out.descs.push(t);
    });
    return out;
  }

  // The description a page card shows: the first of `descs` that says something about this page — 8 words or more,
  // not one in `common` (the site's default, which many pages share) nor one of its wordings ("The official website
  // of the Carolina Panthers with access to tickets, ..."), and naming no season before `season` ("... home games
  // in 2022"). "" when none does.
  var RE_SITE_DESC = /^the official (?:website|web site|site|home ?page) of the carolina panthers\b/i;

  function pageDesc(descs, common, season) {
    var list = Array.isArray(descs) ? descs : [];
    for (var i = 0; i < list.length; i++) {
      var d = PVI.cleanText(str(list[i]));
      if (!d || d.split(" ").length < PAGE_DESC_MIN_WORDS) continue;
      if ((common && common.has && common.has(d)) || RE_SITE_DESC.test(d)) continue;
      if (namesPastSeason(d, season)) continue;
      return d;
    }
    return "";
  }

  // Whether a text names a year before `season` ("Carolina Panthers 2021 Schedule", "Pro Bowl Vote 2023").
  function namesPastSeason(s, season) {
    return (str(s).match(/\b20\d\d\b/g) || []).some(function (y) { return +y < season; });
  }

  // ── An article's linked players ───────────────────────────────────────────────────────────────
  // Writers link a player's (or coach's) name in a story or podcast's text to his roster page. Those names are the
  // article's people (the search finds "claudin" in an article that only names Claudin Cherelus in its text). Only
  // links inside the article text count (the page's menus and related cards are left out): from its first text block
  // ("nfl-c-body-part") to the end of the article. The name is the link's title, else its text. At most PEOPLE_MAX.
  var PEOPLE_MAX = 20, NAME_MAX = 60;
  var RE_ARTICLE_PERSON = /<a\b([^>]*\bhref="(?:https:\/\/www\.panthers\.com)?\/team\/(?:players|coaches)-roster\/[a-z0-9-]+\/?"[^>]*)>([\s\S]*?)<\/a>/g;

  function parseArticlePeople(html) {
    var out = [], seen = {};
    if (typeof html !== "string") return out;
    var start = html.indexOf("nfl-c-body-part");
    if (start === -1) return out;
    var last = html.lastIndexOf("nfl-c-body-part"), stop = html.indexOf("</article>", last);
    var body = html.slice(start, stop === -1 ? last + 20000 : stop), m;
    RE_ARTICLE_PERSON.lastIndex = 0;
    while ((m = RE_ARTICLE_PERSON.exec(body)) && out.length < PEOPLE_MAX) {
      var ta = RE_TITLE_ATTR.exec(m[1]);
      var name = htmlText(ta && ta[1] ? PVI.decodeHtml(ta[1]) : m[2]);
      if (!name || name.length > NAME_MAX || !/[a-z]/i.test(name) || seen[name.toLowerCase()]) continue;
      seen[name.toLowerCase()] = true;
      out.push(name);
    }
    return out;
  }

  // For a query naming a current player or coach (the site widget decides): what was written about him lately leads.
  // A story or podcast whose text links him (people), or any item whose title names him (every word of his name,
  // "Jr."/"III" aside), gains by its age: x4 today, about x2 at three weeks, x1.2 at two months, nothing after. A
  // gallery's people are its photo captions (a practice gallery names 30 players), so they do not count here.
  var NAME_SUFFIX = { jr: 1, sr: 1, ii: 1, iii: 1, iv: 1, v: 1 };
  function nameWords(s) { return str(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(function (w) { return w && !NAME_SUFFIX[w]; }); }

  function mentionsPerson(item, name) {
    var want = nameWords(name).join(" ");
    if (!want || !item) return false;
    var linked = item.type === "story" || item.type === "audio";
    var people = linked && Array.isArray(item.people) ? item.people : [];
    for (var i = 0; i < people.length; i++) if (nameWords(people[i]).join(" ") === want) return true;
    var title = " " + nameWords(item.title).join(" ") + " ";
    return nameWords(name).every(function (w) { return title.indexOf(" " + w + " ") !== -1; });
  }

  function personFactor(item, name, now) {
    if (!mentionsPerson(item, name)) return 1;
    var t = Date.parse(str(item.date));
    if (t !== t) return 1;
    var days = Math.max(0, (now - t) / 86400000);
    return days > 120 ? 1 : 1 + 3 * Math.exp(-days / 21);
  }

  // ── Normalising the published files (widget side) ─────────────────────────────────────────────
  var SUBJECT_MAX = 80, ALIASES_MAX = 24, ALIAS_MAX = 60;

  function cleanAliases(list) {
    var out = [], seen = {};
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < ALIASES_MAX; i++) {
      var a = PVI.cleanText(str(list[i]));
      if (!a || a.length > ALIAS_MAX || seen[a.toLowerCase()]) continue;
      seen[a.toLowerCase()] = true;
      out.push(a);
    }
    return out;
  }

  function cleanSynonyms(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < 200; i++) {
      var g = cleanAliases(list[i]);
      if (g.length >= 2) out.push(g.slice(0, 8));
    }
    return out;
  }

  function personEntry(type, x, path, sub, order) {
    if (!x || !slugOk(x.slug)) return null;
    var title = PVI.cleanText(str(x.title));
    if (!title || title.length > SUBJECT_MAX) return null;
    return { type: type, title: title, url: ORIGIN + path + x.slug + "/", aliases: cleanAliases(x.aliases), sub: sub, order: order };
  }

  // A coach is also found by the job: "head coach", "defensive coordinator" (and "dc"), "quarterbacks coach" (and
  // "qb coach"). Each part of a combined role counts ("Assistant Head Coach/Run Game Coordinator"); "interim" may be
  // left out; a part that is no job on its own ("Assistant", "Senior Offensive Consultant") adds nothing. The
  // matcher takes these whole only (gotoMatcher), so "coaches" is not every coach.
  var RE_ROLE_SPLIT = new RegExp("\\s*(?:/|&|\\band\\b|\\s-\\s)\\s*");
  var RE_JOB = new RegExp("\\b(?:head coach|coordinator)\\b");
  var POSITION_GROUPS = ["quarterbacks", "running backs", "wide receivers", "tight ends", "offensive line", "defensive line",
                         "linebackers", "inside linebackers", "outside linebackers", "secondary", "cornerbacks", "safeties",
                         "special teams"];
  var ROLE_SHORT = { "offensive coordinator": "oc", "defensive coordinator": "dc" };
  var GROUP_SHORT = { quarterbacks: ["qb"], "running backs": ["rb"], "wide receivers": ["wr", "receivers"], "tight ends": ["te"],
                      "offensive line": ["ol"], "defensive line": ["dl"], linebackers: ["lb"], cornerbacks: ["cb"],
                      secondary: ["db", "defensive backs"] };
  function roleAliases(role) {
    var out = [];
    String(role || "").toLowerCase().split(RE_ROLE_SPLIT).forEach(function (part) {
      part = part.trim();
      if (!part) return;
      var plain = part.indexOf("interim ") === 0 ? part.slice(8) : part;
      if (RE_JOB.test(plain)) {
        out.push(part);
        if (plain !== part) out.push(plain);
        if (ROLE_SHORT[plain]) out.push(ROLE_SHORT[plain]);
        if (plain === "special teams coordinator") out.push("special teams coach");
      } else {
        var group = plain.replace(new RegExp("\\s+coach$"), "");
        if (POSITION_GROUPS.indexOf(group) === -1) return;
        out.push(group + " coach");
        (GROUP_SHORT[group] || []).forEach(function (g) { out.push(g + " coach"); });
      }
    });
    return out;
  }

  function playerSub(p) {
    var bits = [];
    if (typeof p.pos === "string" && /^[A-Z]{1,4}$/.test(p.pos)) bits.push(p.pos);
    if (typeof p.num === "number" && p.num >= 0 && p.num < 100) bits.push("#" + p.num);
    var s = bits.join(" ");
    if (typeof p.college === "string" && p.college && p.college.length <= 60) s += (s ? " \u00b7 " : "") + PVI.cleanText(p.college);
    if (typeof p.status === "string" && p.status && p.status !== "Active" && p.status.length <= 30) s += (s ? " \u00b7 " : "") + p.status;
    return "Player" + (s ? " \u00b7 " + s : "");
  }

  function normalizeGoto(json) {
    var entries = [], order = 0, seenUrl = {};
    function add(e) { if (e && !seenUrl[urlKey(e.url)]) { seenUrl[urlKey(e.url)] = true; entries.push(e); } }
    if (json && typeof json === "object") {
      (Array.isArray(json.pages) ? json.pages : []).forEach(function (p) {
        if (!p) return;
        var url = allowedUrl(str(p.url)), title = PVI.cleanText(str(p.title));
        if (!url || !title || title.length > SUBJECT_MAX) return;
        // related: pages shown right after this one when a query names it exactly (gotoMatcher), gated like any link.
        var related = (Array.isArray(p.related) ? p.related : []).map(function (u) { return allowedUrl(str(u)); })
          .filter(Boolean).slice(0, GOTO_SHOWN - 1);
        // thumb, desc: the page's card when it leads the results (its share image, gated like any thumbnail).
        add({ type: "page", title: title, url: url, aliases: cleanAliases(p.aliases), sub: "", order: order++, related: related,
              thumb: thumbIn(p.thumb), desc: truncate(PVI.cleanText(str(p.desc)), DESC_MAX) });
      });
      (Array.isArray(json.players) ? json.players : []).forEach(function (p) {
        add(personEntry("player", p, "/team/players-roster/", p ? playerSub(p) : "", order++));
      });
      (Array.isArray(json.coaches) ? json.coaches : []).forEach(function (c) {
        var role = c && typeof c.role === "string" && c.role.length <= 80 ? PVI.cleanText(c.role) : "";
        var e = personEntry("coach", c, "/team/coaches-roster/", "Coach" + (role ? " \u00b7 " + role : ""), order++);
        if (e && role) e.jobs = cleanAliases(roleAliases(role));
        add(e);
      });
      (Array.isArray(json.legends) ? json.legends : []).forEach(function (l) {
        var y = l && typeof l.year === "number" && l.year > 1990 && l.year < 2100 ? " \u00b7 " + l.year : "";
        add(personEntry("legend", l, "/team/hall-of-honor/", "Hall of Honor" + y, order++));
      });
      // Pages the builder found in the site's sitemap (parseFoundPage): after every other entry, so one listed
      // above with the same URL wins, and marked `auto`, which gotoMatcher matches by name only.
      (Array.isArray(json.found) ? json.found : []).slice(0, FOUND_MAX).forEach(function (p) {
        if (!p) return;
        var url = allowedUrl(str(p.url)), title = PVI.cleanText(str(p.title));
        if (!url || url.indexOf(ORIGIN + "/") !== 0 || !title || title.length > SUBJECT_MAX) return;
        add({ type: "page", auto: true, title: title, url: url, aliases: cleanAliases(p.aliases), sub: "", order: order++,
              related: [], thumb: thumbIn(p.thumb), desc: truncate(PVI.cleanText(str(p.desc)), DESC_MAX) });
      });
    }
    // "Popular Pages": the listed page URLs, in that order, as the entries above (so the same gating applies).
    var quick = [], byKey = {};
    entries.forEach(function (e) { if (e.type === "page") byKey[urlKey(e.url)] = e; });
    (json && Array.isArray(json.quick) ? json.quick : []).forEach(function (u) {
      var e = byKey[urlKey(allowedUrl(str(u)))];
      if (e && quick.indexOf(e) === -1) quick.push(e);
    });
    return { entries: entries, quick: quick, synonyms: cleanSynonyms(json && json.synonyms) };
  }

  // Like a gallery's, a story or podcast thumbnail must be on the thumbnail origin even when given as a full URL.
  function thumbIn(t) {
    var u = t ? PVI.thumbUrl(str(t), THUMB_BASE) : "";
    return u && u.indexOf(THUMB_BASE) === 0 ? u : "";
  }

  function archiveItems(list, section) {
    var s = SECTIONS[section], out = [], seen = {};
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!r || !slugOk(r.slug) || seen[r.slug]) continue;
      var title = PVI.cleanText(str(r.title));
      if (!title) continue;
      seen[r.slug] = true;
      var date = typeof r.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : "";
      out.push({
        type: section === "stories" ? "story" : "audio",
        key: section + "/" + r.slug,
        // A podcast slug is a file name ("hhh234final-mp3"): its words would only add noise to the search.
        slug: section === "stories" ? r.slug : "",
        title: truncate(title, TITLE_MAX),
        desc: truncate(PVI.cleanText(str(r.desc)), DESC_MAX),
        date: date,
        thumb: thumbIn(r.thumb),
        url: ORIGIN + s.path + r.slug,
        // The players its text links (parseArticlePeople, stored by the builder).
        tags: [], people: cleanAliases(r.people).slice(0, PEOPLE_MAX)
      });
    }
    return out;
  }

  function normalizeArchive(json) {
    if (!json || typeof json !== "object" || json.version !== 1) throw new Error("site.json: not a version 1 site index");
    return { stories: archiveItems(json.stories, "stories"), audio: archiveItems(json.audio, "audio") };
  }

  // Fresh cards from the live feed (parseCards output) merged over the archive list: new ones first, a known one
  // takes the feed's text. Returns { items, added, updated }.
  function mergeFresh(items, fresh, section) {
    var fresh2 = archiveItems(fresh, section);
    if (!fresh2.length) return { items: items, added: 0, updated: 0 };
    var byKey = {}, added = [], updated = 0;
    for (var i = 0; i < items.length; i++) byKey[items[i].key] = i;
    var out = items.slice();
    fresh2.forEach(function (f) {
      var at = byKey[f.key];
      if (at == null) { added.push(f); return; }
      var o = out[at];
      if (o.title !== f.title || o.desc !== f.desc || o.date !== f.date || (f.thumb && o.thumb !== f.thumb)) {
        out[at] = { type: o.type, key: o.key, slug: o.slug, title: f.title, desc: f.desc || o.desc, date: f.date || o.date,
                    thumb: f.thumb || o.thumb, url: o.url, tags: o.tags, people: o.people };
        updated++;
      }
    });
    return { items: added.concat(out), added: added.length, updated: updated };
  }

  // ── "Go to" matching ────────────────────────────────────────────────────────────────────────────
  // Words that name the whole site carry no meaning in a page title ("Panthers Official Roster" is "Roster").
  var GENERIC = { carolina: 1, panthers: 1, panther: 1, official: 1, home: 1, page: 1, panthers_com: 1, com: 1 };

  function words(PVS, s) {
    return PVS.tokenize(s).map(function (w) { return PVS.stem(w); }).filter(function (w) { return !GENERIC[w]; });
  }

  function containsRun(hay, needle) {
    if (!needle.length || needle.length > hay.length) return false;
    for (var i = 0; i + needle.length <= hay.length; i++) {
      var ok = true;
      for (var j = 0; j < needle.length && ok; j++) ok = hay[i + j] === needle[j];
      if (ok) return true;
    }
    return false;
  }

  // Up to GOTO_SHOWN entries for a query, best first:
  //   1. the query is exactly an entry's title or one of its aliases ("tickets", "smitty");
  //   2. every query word matches the entry (typos and nicknames through the engine, e.g. "bryse young"),
  //      fewest extra words first;
  //   3. a person's name, or a multi-word alias, appears inside a longer query ("jaycee horn injury").
  // Ties keep the data's order (menu order). When an entry and a page above it in the URL tree both match
  // ("/team/hall-of-honor" and "/team/hall-of-honor/sam-mills"), only the more specific one is kept.
  // A page found in the sitemap (entry.auto) never matches through the engine (no typos, prefixes or synonyms): by
  // name (1 and 3), or as 2 (after the engine's) when every query word is a word of its name and each of
  // AUTO_WORD_MIN+ letters (one at least) is in the names of at most AUTO_WORD_DF entries ("honeywell" -> "Passing it
  // Forward, Presented by Honeywell Technologies", "falcons" -> "All-Time Series vs. Falcons"). So a long title
  // cannot make it a row for a query sharing a common word with it ("bank of america stadium", "tickets").
  var AUTO_WORD_MIN = 4, AUTO_WORD_DF = 2;
  function gotoMatcher(entries, PVS, opts) {
    opts = opts || {};
    var docs = entries.map(function (e) {
      var keep = !e.auto && words(PVS, e.title).join(" ");
      return { title: keep ? e.title : "", tags: e.auto ? [] : e.aliases.slice(), desc: "", slug: "", date: "", people: [], _e: e };
    });
    var engine = PVS.create(docs, { now: 0, synonyms: opts.synonyms, prefixMaxLen: 3 });
    var byUrl = {};
    entries.forEach(function (e) { if (!byUrl[urlKey(e.url)]) byUrl[urlKey(e.url)] = e; });
    // Per entry: its title's words and each alias's words. Inside a longer query a page needs a multi-word title
    // or alias ("season tickets" must not make every "... tickets" query a PSL row); a person also matches on a
    // curated one-word nickname ("smitty touchdown").
    // A coach's job titles (entry.jobs) count only whole: the query is the job, or holds it ("who is the dc").
    var names = entries.map(function (e) {
      var list = [{ w: words(PVS, e.title), alias: false }];
      e.aliases.forEach(function (a) { list.push({ w: words(PVS, a), alias: true }); });
      (e.jobs || []).forEach(function (a) { list.push({ w: words(PVS, a), alias: true, job: true }); });
      return list;
    });
    // Per entry, the words of its title and aliases; per word, how many entries' names hold it.
    var nameWords = names.map(function (list) {
      var set = new Set();
      list.forEach(function (n) { if (!n.job) n.w.forEach(function (w) { set.add(w); }); });
      return set;
    });
    var df = new Map();
    nameWords.forEach(function (set) { set.forEach(function (w) { df.set(w, (df.get(w) || 0) + 1); }); });
    function autoWords(i, qw) {
      return qw.every(function (w) { return nameWords[i].has(w) && (w.length < AUTO_WORD_MIN || df.get(w) <= AUTO_WORD_DF); }) &&
        qw.some(function (w) { return w.length >= AUTO_WORD_MIN; });
    }
    return function (query) {
      var qw = words(PVS, query || "");
      if (!qw.length) return [];
      var qs = qw.join(" "), picks = new Map();
      function pick(i, rank, extra, score) {
        var cur = picks.get(i);
        if (!cur || rank < cur.rank || (rank === cur.rank && extra < cur.extra)) picks.set(i, { i: i, rank: rank, extra: extra, score: score || 0 });
      }
      entries.forEach(function (e, i) {
        names[i].forEach(function (n) {
          if (!n.w.length) return;
          if (n.w.join(" ") === qs) pick(i, 1, 0, 0);
          else if (qw.length > n.w.length && (n.w.length >= 2 || (n.alias && e.type !== "page")) && containsRun(qw, n.w)) {
            pick(i, 3, qw.length - n.w.length, 0);
          }
        });
        // After every engine match of the same rank (those count extra words up to 99): "tmac" is Tetairoa McMillan
        // (a curated nickname) before the promotions that name him.
        if (e.auto && autoWords(i, qw)) pick(i, 2, 100 + Math.max(0, names[i][0].w.length - qw.length), 0);
      });
      // The engine gets the query without the site-wide words too ("panthers bryse young" -> "bryse young"), or
      // it would require "panthers" of every entry. Extra words count only against a name holding every query word
      // as a whole word, so a typo or prefix hit ("jones" -> "Fan Zone") sorts after an exact one (Patrick Jones II).
      var eq = PVS.tokenize(query || "").filter(function (w) { return !GENERIC[PVS.stem(w)]; }).join(" ");
      var res = eq ? engine.search(eq, { limit: 20 }) : { partial: true, results: [] };
      if (!res.partial) {
        res.results.forEach(function (r) {
          var i = docs.indexOf(r.video);
          if (i < 0 || entries[i].auto) return;
          var best = Infinity;
          names[i].forEach(function (n) {
            if (n.job) return;
            if (n.w.length && qw.every(function (w) { return n.w.indexOf(w) >= 0; })) best = Math.min(best, Math.max(0, n.w.length - qw.length));
          });
          pick(i, 2, best === Infinity ? 99 : best, r.score);
        });
      }
      var list = Array.from(picks.values()).sort(function (a, b) {
        return a.rank - b.rank || a.extra - b.extra || b.score - a.score || entries[a.i].order - entries[b.i].order;
      }).map(function (p) { return entries[p.i]; });
      // A page gives way to one below it in the URL tree only when that one matched better, or as well through a
      // name in the query ("hall of honor sam mills" shows only Sam Mills). Two engine matches (rank 2) both hold
      // every query word, so the child adds nothing: "tikets" keeps /tickets/ next to /tickets/psls.
      var rankOf = new Map();
      picks.forEach(function (p) { rankOf.set(entries[p.i], p.rank); });
      // A found page (auto) below a curated or menu page hides it only when it matched strictly better: a new
      // "/training-camp/2027-training-camp" named "Training Camp" follows the Training Camp page, never replaces it.
      var kept = list.filter(function (e) {
        return !list.some(function (o) {
          var ro = rankOf.get(o), re = rankOf.get(e);
          return o !== e && urlKey(o.url).indexOf(urlKey(e.url) + "/") === 0 &&
            (ro < re || (ro === re && re !== 2 && !(o.auto && !e.auto)));
        });
      });
      // A query that names a page outright: its title or an alias, or one word of 5+ letters spelled a little off
      // ("tikets", "schedual"; a short word's near miss is too often another word: "hats" -> "CATS"). That page
      // brings its curated related pages right after it ("tickets": Tickets, Schedule, Single-Game Tickets), and
      // list.exact tells the search page those rows are its top results.
      var top = kept[0], out = kept, raw = PVS.tokenize(query || "");
      // A found page (auto) leads only when the query is its name in two words or more ("tree lighting"); named in
      // one word ("credentials") it stays a Go-to row above the usual Top Results.
      var named = !!top && top.type === "page" && (top.auto ? rankOf.get(top) === 1 && qw.length >= 2 :
        rankOf.get(top) === 1 || (rankOf.get(top) === 2 && raw.length === 1 && raw[0].length >= 5));
      if (named && top.related && top.related.length) {
        var rel = top.related.map(function (u) { return byUrl[urlKey(u)]; }).filter(function (e) { return e && e !== top; });
        out = [top].concat(rel, kept.slice(1).filter(function (e) { return rel.indexOf(e) === -1; }));
      }
      out = out.slice(0, GOTO_SHOWN);
      Object.defineProperty(out, "exact", { value: named });   // not enumerable: the list stays a plain list
      return out;
    };
  }

  return {
    version: "1.0.0",
    ORIGIN: ORIGIN,
    FEED_MAX: FEED_MAX,
    DESC_MAX: DESC_MAX,
    SECTIONS: SECTIONS,
    ALLOWED: ALLOWED,
    allowedUrl: allowedUrl,
    urlKey: urlKey,
    feedUrl: feedUrl,
    parseCards: parseCards,
    parseRoster: parseRoster,
    parseCoaches: parseCoaches,
    parseHallOfHonor: parseHallOfHonor,
    parseMenus: parseMenus,
    parseArticlePeople: parseArticlePeople,
    mentionsPerson: mentionsPerson,
    personFactor: personFactor,
    FOUND_MAX: FOUND_MAX,
    parseSitemap: parseSitemap,
    foundSkip: foundSkip,
    parseFoundPage: parseFoundPage,
    parsePageMeta: parsePageMeta,
    pageDesc: pageDesc,
    namesPastSeason: namesPastSeason,
    labelCase: labelCase,
    normalizeGoto: normalizeGoto,
    normalizeArchive: normalizeArchive,
    mergeFresh: mergeFresh,
    gotoMatcher: gotoMatcher,
    roleAliases: roleAliases
  };
}));
