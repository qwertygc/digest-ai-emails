/*
 * digest-lib.js — logique pure du digest (sans aucune API Thunderbird),
 * pour rester testable isolément. Chargé par background.js avant lui.
 * Même raisonnement que le script eml-digest.py : regroupement thématique
 * en un appel (extraits courts), puis synthèse par thématique (extraits
 * longs), lignes « à retenir » par message, mémoire des traitements.
 */

var EXTRACT_CHARS = 900;
var EXTRACT_CHARS_CLUSTER = 400;
var MAX_URLS_PER_MESSAGE = 15;  // classement des liens d'un message
var MAX_FREQ_LINKS = 15;        // section « liens les plus fréquents »
var MIN_FREQ_SECTION = 2;       // en dessous, la section n'apparaît pas
var MAX_ID_LINKS = 30;          // section « liens identifiés » (toutes adresses)
var MIN_ID_LINKS_SECTION = 3;   // en dessous, la section n'apparaît pas

/* ------------------------- texte & URLs ------------------------- */

function normalizeText(text) {
  return String(text || '')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(str) {
  return String(str)
    .replace(/&#(\d+);/g, function (m, code) {
      var n = parseInt(code, 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, function (m, hex) {
      var n = parseInt(hex, 16);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'");
}

/* HTML -> texte : script/style ignorés, balises de bloc = sauts de ligne.
 * Volontairement sans DOMParser : cette logique est aussi testée hors
 * Thunderbird, et le HTML des newsletters se prête bien au nettoyage regex. */
function htmlToText(html) {
  var text = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/blockquote|\/h[1-6])(\s[^>]*)?>/gi, '\n')
    .replace(/<(p|div|li|tr|blockquote|h[1-6])(\s[^>]*)?>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  return decodeEntities(text);
}

/* Toutes les URL cliquables d'un fragment HTML (l'article d'origine d'une
 * newsletter vit souvent uniquement dans un href). */
function hrefsOf(html) {
  var out = [];
  var re = /<a\s[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
  var m = re.exec(html);
  while (m) {
    var url = (m[1] || m[2] || '').trim();
    var label = htmlToText(m[3] || '').replace(/\s+/g, ' ').trim();
    if (url) out.push({ url: url, label: truncateChars(label, 120) });
    m = re.exec(html);
  }
  return out;
}

var URL_STOPWORDS = ['unsubscribe', 'unsub', 'preferences', 'mailto:',
  'list-manage', '/u/', 'tracking', 'web.archive.org'];

function isUsefulUrl(url) {
  var low = String(url || '').toLowerCase();
  if (low.indexOf('http://') !== 0 && low.indexOf('https://') !== 0) {
    return false; // liens relatifs : inutilisables hors du message
  }
  for (var i = 0; i < URL_STOPWORDS.length; i++) {
    if (low.indexOf(URL_STOPWORDS[i]) >= 0) return false;
  }
  return true;
}

function extractUrls(text) {
  var out = [];
  var re = /https?:\/\/[^\s<>"')\]]+/gi;
  var m = re.exec(text);
  while (m) {
    var url = m[0].replace(/[.,;]+$/, '');
    if (isUsefulUrl(url) && out.indexOf(url) < 0) out.push(url);
    m = re.exec(text);
  }
  return out;
}

/* Détourage des redirections Google (Alertes Google / Scholar) :
 * https://www.google.com/url?q=<cible>… rend l'adresse réelle. */
function unwrapRedirect(url) {
  var u = String(url || '');
  var re = /^https?:\/\/[^\/]*\.?google\.[a-z.]{2,10}\/url\?/i;
  if (!re.test(u)) return u;
  var params = u.split('?')[1] || '';
  var kv = {};
  params.split('&').forEach(function (p) {
    var i = p.indexOf('=');
    if (i > 0) {
      try {
        kv[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1));
      } catch (e) {
        kv[p.slice(0, i)] = p.slice(i + 1);
      }
    }
  });
  var target = kv.q || kv.url || kv.u || '';
  return target.indexOf('http') === 0 ? target : u;
}

/* Paramètres de pistage retirés pour que deux occurrences du même
 * article (alertes successives, variantes d'URL) fusionnent. */
var TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign',
  'utm_term', 'utm_content', 'fbclid', 'gclid', 'mc_cid', 'mc_eid',
  'ref_src', 'igshid', 'spm', 'replytocom'];

function normalizeUrl(url) {
  var u = unwrapRedirect(url).split('#')[0];
  var idx = u.indexOf('?');
  if (idx < 0) return u;
  var base = u.slice(0, idx);
  var kept = u.slice(idx + 1).split('&').filter(function (p) {
    return TRACKING_PARAMS.indexOf(p.split('=')[0].toLowerCase()) < 0;
  });
  return kept.length ? base + '?' + kept.join('&') : base;
}

function hostOf(url) {
  var m = String(url || '').match(/^https?:\/\/([^\/?#]+)/i);
  return m ? m[1].replace(/^www\./, '') : '';
}

/* Classe les URL brutes d'un message : normalisées, comptées, les plus
 * fréquentes d'abord, puis par ordre d'apparition. */
function rankUrls(rawUrls, max) {
  var order = [];
  var counts = {};
  (rawUrls || []).forEach(function (raw) {
    var item = typeof raw === 'string' ? { url: raw, label: '' } : (raw || {});
    var u = normalizeUrl(item.url);
    if (!u || !isUsefulUrl(u)) return;
    if (counts[u] == null) {
      counts[u] = { url: u, label: item.label || '', count: 0 };
      order.push(u);
    }
    if (item.label && !counts[u].label) counts[u].label = item.label;
    counts[u].count++;
  });
  var list = order.map(function (u) { return counts[u]; });
  list.forEach(function (e, i) { e.rank = i; });
  list.sort(function (a, b) {
    return b.count - a.count || a.rank - b.rank;
  });
  return typeof max === 'number' ? list.slice(0, max) : list;
}

function truncateChars(text, maxChars) {
  if (text.length <= maxChars) return text;
  var cut = text.slice(0, maxChars);
  var pos = cut.lastIndexOf(' ');
  if (pos > maxChars * 0.6) cut = cut.slice(0, pos);
  return cut.replace(/\s+$/, '') + '…';
}

/* Empreinte stable et courte (FNV-1a, deux passes pour 12 hex).
 * Sert d'identifiant de message côté LLM et de clé de mémoire. */
function shortId(str) {
  function fnv1a(seed, suffix) {
    var h = 0x811c9dc5;
    var s = seed + (suffix || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }
  return fnv1a(str, '') + fnv1a(str, '|2').slice(0, 4);
}

/* ------------------------- extraction d'un message ------------------------- */

/* Récursif sur l'arbre de parties renvoyé par browser.messages.getFull :
 * on collecte text/plain et text/html, on ignore les pièces jointes
 * (corps non textuels). */
function walkParts(part, plains, htmls) {
  if (!part || typeof part !== 'object') return;
  var kids = part.parts || [];
  for (var i = 0; i < kids.length; i++) walkParts(kids[i], plains, htmls);
  var contentType = String(part.contentType || '').toLowerCase();
  var body = typeof part.body === 'string' ? part.body : '';
  if (!body) return;
  if (contentType === 'text/plain') plains.push(body);
  else if (contentType === 'text/html') htmls.push(body);
}

/* header : MessageHeader Thunderbird (subject, author, date).
 * full : arbre getFull. Renvoie l'objet de travail du digest, en-tête
 * normalisé + extraits courts/longs + première URL utile. Comme dans la
 * version Python : le texte conservé est le plus long entre le text/plain
 * et le HTML nettoyé (les newsletters ont souvent un plain minimal). */
function extractMessage(header, full) {
  var plains = [];
  var htmls = [];
  walkParts(full, plains, htmls);

  var plain = normalizeText(plains.filter(Boolean).join('\n\n'));
  var htmlText = normalizeText(htmls.filter(Boolean).map(htmlToText).join('\n\n'));
  var text = htmlText.length > plain.length ? htmlText : plain;

  /* URL candidates : celles du texte d'abord, puis les href du HTML.
   * Toutes conservées (un message d'Alerte Google contient plusieurs
   * résultats), détourées et normalisées, classées par fréquence. */
  var urlCandidates = extractUrls(text).map(function (u) {
    return { url: u, label: '' };
  });
  for (var i = 0; i < htmls.length; i++) {
    var partHrefs = hrefsOf(htmls[i]);
    for (var j = 0; j < partHrefs.length; j++) {
      if (isUsefulUrl(partHrefs[j].url)) urlCandidates.push(partHrefs[j]);
    }
  }
  var urls = rankUrls(urlCandidates, MAX_URLS_PER_MESSAGE);

  var author = String(header.author || '').trim();
  var m = author.match(/<([^>]+)>/);
  var addr = m ? m[1].trim() : author.replace(/^"/, '').replace(/"$/, '');
  var domain = addr.indexOf('@') > 0 ? addr.split('@').pop() : '';
  var senderName = author.replace(/\s*<[^>]*>\s*$/, '').replace(/^"|"$/g, '');
  var dateMs = header.dateMs != null ? header.dateMs
    : (header.date != null ? header.date : null);
  var dateStr = dateMs ? new Date(dateMs).toLocaleDateString('fr-FR') : '';

  var words = text.split(/\s+/).filter(Boolean).length;
  var subject = String(header.subject || '(sans objet)').trim();
  subject = subject.replace(/^(re|fwd?|fw|tr)\s*:\s*/i, '');
  subject = subject.replace(/\s+/g, ' ') || '(sans objet)';

  return {
    id: shortId(subject + '|' + author + '|' + dateMs + '|' + text.slice(0, 4000)),
    msgId: header.id != null ? header.id : null,
    subject: subject,
    senderName: senderName,
    sender: addr,
    domain: domain,
    dateMs: dateMs,
    dateStr: dateStr,
    readingTime: words ? Math.max(1, Math.round(words / 200)) : 0,
    url: urls.length ? urls[0].url : '',
    urls: urls,
    extract: text ? truncateChars(text, EXTRACT_CHARS) : '',
    extractShort: text ? truncateChars(text, EXTRACT_CHARS_CLUSTER) : '',
    hasText: !!text
  };
}

/* Bloc « Liens cités » pour les alertes Google (Alerts / Scholar) :
 * « libellé » → URL, injecté dans le prompt quand l'option est active
 * (message.withLinks), pour que la synthèse s'appuie sur les articles
 * référencés et pas seulement sur le corps du mail. */
function linksBlock(message) {
  var list = message.urls || [];
  var lines = [];
  for (var i = 0; i < list.length && lines.length < 10; i++) {
    var u = list[i];
    if (!u || !u.url) continue;
    var label = u.label && u.label.length >= 8 ? u.label : hostOf(u.url);
    lines.push('- « ' + label + ' » : ' + u.url);
  }
  return lines.length ? 'Liens cités dans ce message :\n' + lines.join('\n') : '';
}

/* Bloc envoyé au LLM : [id] « objet » — expéditeur, date + extrait. */
function buildBlock(message, short, maxChars) {
  var source = message.domain || message.sender || 'source inconnue';
  var head = '[' + message.id + '] « ' + message.subject + ' » — ' + source;
  if (message.dateStr) head += ', ' + message.dateStr;
  var extract = short ? message.extractShort : message.extract;
  if (typeof maxChars === 'number' && maxChars >= 0 && extract.length > maxChars) {
    extract = maxChars > 0 ? truncateChars(extract, maxChars) : '';
  }
  var links = message.withLinks ? linksBlock(message) : '';
  return head + '\n' +
    (extract || "(texte indisponible, se fier à l'objet et à l'expéditeur)") +
    (links ? '\n' + links : '');
}

/* ------------------------- prompts (mêmes que le script Python) ------------------------- */

function clusterPrompt(messages, watchTopics, maxChars) {
  var listing = messages.map(function (m) { return buildBlock(m, true, maxChars); })
    .join('\n\n');
  var watchBlock = '';
  if (watchTopics.length) {
    watchBlock =
      "Thématiques de veille prioritaires : " + watchTopics.join(' ; ') + ".\n" +
      "- crée un groupe avec EXACTEMENT cet intitulé dès qu'au moins un " +
      "message s'y rattache de près ou de loin (même un seul) ;\n" +
      "- n'invente jamais de contenu : un intitulé sans message " +
      "correspondant ne doit PAS apparaître dans la réponse ;\n" +
      "- les messages restants sont regroupés dans des thématiques libres.\n\n";
  }
  return {
    system: "Tu es un assistant de veille médiatique. On te fournit une liste de " +
      "messages de veille identifiés par un identifiant alphanumérique entre " +
      "crochets. Ta seule tâche est le regroupement thématique. Réponds " +
      "uniquement en JSON valide, sans texte autour.",
    user: "Regroupe les messages suivants par thématique. Les messages qui parlent " +
      "du même sujet, événement, dossier ou secteur = même groupe.\n" +
      "Règles :\n" + watchBlock +
      "- vise entre 2 et 8 groupes, selon la diversité réelle des sujets ;\n" +
      "- chaque identifiant doit apparaître exactement une fois dans toute la " +
      "réponse, aucun oubli, aucun doublon ;\n" +
      "- les messages isolés sans vraie thématique commune vont dans un groupe " +
      "\"Divers\" ;\n" +
      "- le nom du groupe (champ \"theme\") est court et informatif, en français " +
      "(3 à 6 mots, ex. \"Guerre commerciale entre les États-Unis et l'UE\").\n\n" +
      "Format de réponse exact :\n" +
      '{"groups": [{"theme": "…", "article_ids": ["ab12cd34ef"]}, ' +
      '{"theme": "Divers", "article_ids": ["99aa88bb77"]}]}\n\n' +
      "Messages :\n" + listing
  };
}

function clusterFixPrompt(missingIds, messages, maxChars) {
  var missing = messages.filter(function (m) {
    return missingIds.indexOf(m.id) >= 0;
  });
  return "Ta réponse précédente a oublié ces identifiants : " + missingIds.join(', ') +
    ". Renvoie TOUS les groupes (y compris ceux déjà corrects, tels quels dans ta " +
    "réponse précédente) avec chaque identifiant exactement une fois, au même format " +
    "JSON. Voici seulement les messages oubliés :\n" +
    missing.map(function (m) { return buildBlock(m, true, maxChars); }).join('\n\n');
}

function summaryPrompt(theme, messages, maxChars) {
  var listing = messages.map(function (m) { return buildBlock(m, false, maxChars); })
    .join('\n\n');
  return {
    system: "Tu es un journaliste de presse qui prépare une revue de veille en " +
      "français, précise, factuelle et sans langue de bois. Réponds " +
      "uniquement en JSON valide, sans texte autour.",
    user:
      "Voici " + messages.length + " messages de veille en lien avec la thématique « " +
      theme + " ».\n\n" +
      "1) Rédige (champ \"synthese\") un résumé en UN SEUL paragraphe (5 à 8 " +
      "phrases, pas de listes, pas de titre, pas de mise en forme) qui donne " +
      "les faits clés, signale les angles ou nuances entre sources en les " +
      "citant naturellement (ex. « selon le CNRS… »), et reste fidèle aux " +
      "extraits : n'invente rien.\n" +
      "2) Pour CHAQUE message (champ \"points\"), écris \"ligne\" : une seule " +
      "phrase de 8 à 14 mots, en français, qui résume l'apport propre de ce " +
      "message (pas un doublon de son objet). Reprends l'identifiant exact " +
      "entre crochets.\n\n" +
      "Format de réponse exact :\n" +
      '{"synthese": "…", "points": [{"id": "ab12cd34ef", "ligne": "…"}]}\n\n' +
      "Messages :\n" + listing
  };
}

/* ------------------------- réponses LLM ------------------------- */

/* JSON strict, puis repli : premier objet {...} équilibré si la réponse
 * est entourée de prose ou d'un bloc ```json. */
function parseLlmJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (e) { /* on passe au repli */ }
  var depth = 0, start = -1;
  for (var i = 0; i < raw.length; i++) {
    var ch = raw[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          return JSON.parse(raw.slice(start, i + 1));
        } catch (e) {
          start = -1;
        }
      }
    }
  }
  return null;
}

/* Clustering : groupes non vides, identifiants connus, aucun doublon.
 * Repli global : tout dans « Divers ». */
function parseGroups(raw, validIds) {
  var data = parseLlmJson(raw);
  if (!data || !Array.isArray(data.groups) || !data.groups.length) {
    return null; // l'appelant affiche l'avertissement et part sur Divers
  }
  var valid = new Set(validIds);
  var groups = [], seen = new Set();
  for (var i = 0; i < data.groups.length; i++) {
    var g = data.groups[i];
    if (!g || typeof g !== 'object') continue;
    var ids = [];
    var rawIds = Array.isArray(g.article_ids) ? g.article_ids : [];
    for (var j = 0; j < rawIds.length; j++) {
      var id = String(rawIds[j]);
      if (valid.has(id) && !seen.has(id)) {
        ids.push(id);
        seen.add(id);
      }
    }
    var theme = String(g.theme || '').trim() || 'Divers';
    if (ids.length) groups.push({ theme: theme, article_ids: ids });
  }
  return groups.length ? groups
    : [{ theme: 'Divers', article_ids: validIds.slice() }];
}

function missingIds(groups, messages) {
  var classified = new Set();
  groups.forEach(function (g) {
    g.article_ids.forEach(function (id) { classified.add(id); });
  });
  return messages.filter(function (m) { return !classified.has(m.id); })
    .map(function (m) { return m.id; });
}

/* Synthèse : {'synthese': str, 'points': {id: ligne}} ; null si illisible. */
function parseSummary(raw) {
  var data = parseLlmJson(raw);
  if (data && typeof data.synthese === 'string' && data.synthese.trim()) {
    var points = {};
    var list = Array.isArray(data.points) ? data.points : [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && typeof p === 'object' && p.id && typeof p.ligne === 'string'
        && p.ligne.trim()) {
        points[String(p.id)] = p.ligne.trim();
      }
    }
    return { synthese: data.synthese.trim(), points: points };
  }
  return null;
}

/* ------------------------- tri & rendu ------------------------- */

function watchRank(theme, watchTopics) {
  var t = String(theme).trim().toLowerCase();
  for (var i = 0; i < watchTopics.length; i++) {
    var low = String(watchTopics[i]).trim().toLowerCase();
    if (low && (t === low || t.indexOf(low) >= 0 || low.indexOf(t) >= 0)) {
      return i;
    }
  }
  return watchTopics.length;
}

/* Veille d'abord (ordre des thèmes donnés), puis les groupes les plus fournis. */
function sortDigest(digest, watchTopics) {
  return digest.slice().sort(function (a, b) {
    var ra = watchRank(a.theme, watchTopics);
    var rb = watchRank(b.theme, watchTopics);
    if (ra !== rb) return ra - rb;
    return b.messages.length - a.messages.length;
  });
}

function sumReadingTime(messages) {
  return messages.reduce(function (sum, m) { return sum + (m.readingTime || 0); }, 0);
}

function formatReadingTime(minutes) {
  if (!minutes) return '';
  if (minutes < 60) return minutes + ' min';
  var h = Math.floor(minutes / 60);
  var rest = minutes % 60;
  return h + ' h' + (rest ? ' ' + ('0' + rest).slice(-2) : '');
}

/* Page complète de la revue. CSS intégré (pas de CDN : les pages d'extension
 * sont consultables hors ligne et le CSP est plus serein ainsi).
 * meta : {title, model, total} ; opts : {sectionsOpen, watchTopics}. */
var DIGEST_CSS = [
  'body{margin:0 auto;max-width:760px;padding:0 1rem 2rem;',
  'font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
  'color:#202020;line-height:1.55;background:#fdfdfd}',
  'h1{font-size:1.5rem;margin:.3rem 0}header{border-bottom:1px solid #ddd;padding-top:1.5rem}',
  'p.kicker{letter-spacing:.14em;text-transform:uppercase;font-size:.75rem;',
  'color:#777;margin:0 0 .2rem}p.meta{color:#777;font-size:.85rem;margin:.4rem 0 0}',
  'details.theme{margin:1.1rem 0;border:1px solid #ddd;border-radius:8px;padding:0 .9rem;background:#fff}',
  'details.theme summary{cursor:pointer;padding:.7rem 0;font-weight:600}',
  'details.theme summary .num{font-weight:400;color:#999;font-size:.9rem}',
  'details.theme summary .count{font-size:.72rem;font-weight:400;color:#888;',
  'border:1px solid #ddd;border-radius:99px;padding:.1rem .55rem;white-space:nowrap}',
  'p.summary{margin:.2rem 0 .6rem}',
  'details.theme ul{list-style:none;margin:.3rem 0 .9rem;padding:0}',
  'details.theme li{border-top:1px solid #eee;padding:.5rem 0 .55rem}',
  'details.theme a{color:#0b6bcc;text-decoration:none}',
  'details.theme a:hover{text-decoration:underline}',
  '.point{display:block;color:#777;font-style:italic;font-size:.92rem}',
  '.src{color:#999;font-size:.82rem}',
  '.links{display:block;margin:.25rem 0 0;font-size:.78rem}',
  '.links a{margin-right:.55rem}',
  '.pin{color:#0b6bcc}' ,
  'details.linksbox{background:#fffbe6;border-color:#e8d48b}',
  '.nolink{color:#202020}',
  'footer{border-top:1px solid #ddd;margin-top:2rem;padding:.8rem 0;',
  'color:#999;font-size:.8rem}'
].join('');

function num(n) {
  return new Intl.NumberFormat('fr-FR').format(n);
}

/* Fréquence des liens à l'échelle du digest : combien de messages citent
 * chaque URL normalisée (Alertes Google successives : le même article
 * revient, les paramètres de pistage doivent fusionner). */
function topLinks(digest, max, minMsgs) {
  var order = [];
  var byUrl = {};
  digest.forEach(function (group) {
    (group.messages || []).forEach(function (m) {
      var list = m.urls && m.urls.length ? m.urls :
        (m.url ? [{ url: m.url }] : []);
      list.forEach(function (u) {
        var e = byUrl[u.url];
        if (!e) {
          e = byUrl[u.url] = {
            url: u.url, msgs: 0, hits: 0,
            sample: m.subject, msgId: m.msgId != null ? m.msgId : null,
            host: hostOf(u.url)
          };
          order.push(u.url);
        }
        e.msgs++;
        e.hits += (u.count || 1);
      });
    });
  });
  return order.map(function (u) { return byUrl[u]; })
    .filter(function (e) { return e.msgs >= (minMsgs || 2); })
    .sort(function (a, b) {
      return b.msgs - a.msgs || b.hits - a.hits;
    })
    .slice(0, max || MAX_FREQ_LINKS);
}

function renderDigestHtml(digest, meta, opts) {
  opts = opts || {};
  var watchKey = opts.watchTopics || [];
  var now = new Date();
  var today = now.toLocaleDateString('fr-FR');
  var clock = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  var allTime = formatReadingTime(digest.reduce(function (s, g) {
    return s + sumReadingTime(g.messages);
  }, 0));
  var title = escHtml(meta.title || 'Revue de veille') + ' — ' + today;
  var metaLine = escHtml(meta.total + ' message' + (meta.total > 1 ? 's' : '') +
    ' · ' + digest.length + ' thématique' + (digest.length > 1 ? 's' : '') +
    (allTime ? ' · ' + allTime + ' de lecture' : '') +
    ' — LLM (' + meta.model + '), généré le ' + today + ' à ' + clock);

  /* Section « liens les plus fréquents » : uniquement si assez de liens
   * reviennent dans plusieurs messages (typique des alertes). */
  var frequentlyUsed = topLinks(digest, MAX_FREQ_LINKS, 2);
  var freqHtml = '';
  if (frequentlyUsed.length >= MIN_FREQ_SECTION) {
    var freqItems = frequentlyUsed.map(function (e) {
      return '        <li><a href="' + escHtml(e.url) + '">' +
        escHtml(e.sample) + '</a> <span class="src">' +
        escHtml(e.host) + ' · dans ' + e.msgs +
        (e.msgs > 1 ? ' messages' : ' message') + '</span></li>';
    }).join('\n');
    freqHtml = '      <details class="theme freq" open>\n' +
      '        <summary>Liens les plus fréquents <span class="count">top ' +
      frequentlyUsed.length + '</span></summary>\n' +
      '        <p class="summary">Adresses citées dans plusieurs messages ' +
      'du dossier, classées par fréquence (redirections Google ' +
      'détourées, pistage retiré).</p>\n' +
      '        <ul>\n' + freqItems + '\n        </ul>\n' +
      '      </details>\n';
  }

  /* Section « liens identifiés » : toutes les adresses normalisées relevées
   * dans les messages, surlignée, classées par nombre de messages citant le
   * lien — pensée pour les dossiers Alertes Google / Google Scholar.
   * ✉ rouvre le mail source dans Thunderbird (data-msgid). */
  var identified = topLinks(digest, MAX_ID_LINKS, 1);
  var idHtml = '';
  if (identified.length >= MIN_ID_LINKS_SECTION) {
    var idItems = identified.map(function (e) {
      var mail = e.msgId != null
        ? ' <a href="#" data-msgid="' + escHtml(e.msgId) +
          '" class="openmsg" title="Ouvrir le mail source dans Thunderbird">\u2709</a>'
        : '';
      return '        <li><a href="' + escHtml(e.url) + '">' +
        escHtml(e.sample || e.host) + '</a>' + mail +
        ' <span class="src">' + escHtml(e.host) + ' \u00b7 dans ' + e.msgs +
        (e.msgs > 1 ? ' messages' : ' message') + '</span></li>';
    }).join('\n');
    idHtml = '      <details class="theme linksbox" open>\n' +
      '        <summary>Liens identifiés <span class="count">' +
      identified.length + ' adresses</span></summary>\n' +
      '        <p class="summary">Toutes les adresses relevées dans les messages ' +
      '(redirections Google détournées, pistage retiré), classées par nombre de ' +
      'messages citant le lien — pensé pour les dossiers Alertes Google et ' +
      'Google Scholar. ✉ = ouvrir le mail source dans Thunderbird.</p>\n' +
      '        <ul>\n' + idItems + '\n        </ul>\n' +
      '      </details>\n';
  }

  var sections = digest.map(function (group, n) {
    var isWatch = watchRank(group.theme, watchKey) < watchKey.length;
    var pin = isWatch ? '<span class="pin" title="Thématique de veille">★</span> ' : '';
    var themeTime = formatReadingTime(sumReadingTime(group.messages));
    var count = group.messages.length;
    var badge = escHtml(count + ' message' + (count > 1 ? 's' : '') +
      (themeTime ? ' · ' + themeTime : ''));
    var rows = group.messages.map(function (m) {
      var star = isWatch
        ? '<span class="pin" title="Th\u00e9matique de veille">\u2605</span> ' : '';
      var item = star + (m.msgId != null
        ? '<a href="#" data-msgid="' + escHtml(m.msgId) +
          '" class="openmsg" title="Ouvrir le message dans Thunderbird">' +
          escHtml(m.subject) + '</a>'
        : '<span class="nolink">' + escHtml(m.subject) + '</span>');
      var metas = [];
      if (m.domain) {
        metas.push(m.url
          ? '<a href="' + escHtml(m.url) + '" title="Source : ' + escHtml(m.url) + '">' +
            escHtml(m.domain) + '</a>'
          : escHtml(m.domain));
      }
      if (m.dateStr) metas.push(escHtml(m.dateStr));
      if (m.readingTime) metas.push(escHtml(m.readingTime + ' min'));
      if (metas.length) {
        item += ' <span class="src">' + metas.join(' · ') + '</span>';
      }
      var point = group.points[m.id];
      if (point) item += '<span class="point">' + escHtml(point) + '</span>';
      /* Liens supplémentaires du message (Alertes Google : un message,
       * plusieurs résultats) : domaines cliquables, plafonnés. */
      var more = (m.urls || []).slice(1, 7);
      if ((m.urls || []).length > 1) {
        item += ' <span class="links">' + more.map(function (u) {
          return '<a href="' + escHtml(u.url) + '">' +
            escHtml(hostOf(u.url) || u.url) + '</a>';
        }).join(' ') +
          (m.urls.length > 7 ? ' +' + (m.urls.length - 7) : '') +
          '</span>';
      }
      return '        <li>' + item + '</li>';
    }).join('\n');
    return '      <details class="theme"' + (opts.sectionsOpen ? ' open' : '') + '>\n' +
      '        <summary><span class="num">' + (n + 1) + '.</span> ' + pin +
      escHtml(group.theme) + ' <span class="count">' + badge + '</span></summary>\n' +
      '        <p class="summary">' + escHtml(group.summary) + '</p>\n' +
      '        <ul>\n' + rows + '\n        </ul>\n' +
      '      </details>';
  }).join('\n');

  return '<!DOCTYPE html>\n<html lang="fr">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<base target="_blank">\n' +
    '<title>' + title + '</title>\n' +
    '<style>' + DIGEST_CSS + '</style>\n' +
    '</head>\n<body>\n<header>\n' +
    '  <p class="kicker">' + title + '</p>\n' +
    '  <h1>' + escHtml(meta.title || 'Revue de veille') + '</h1>\n' +
    '  <p class="meta">' + metaLine + '</p>\n' +
    '</header>\n<main>\n' + freqHtml + idHtml + sections + '\n</main>\n' +
    '<footer>Digest produit par l\'extension « Digest IA » (Thunderbird, LLM au choix).' +
    ' Les résumés sont générés par IA : vérifiez les messages sources avant de citer.\n' +
    '</footer>\n</body>\n</html>\n';
}

function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
