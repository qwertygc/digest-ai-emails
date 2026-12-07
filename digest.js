/* digest.js — affiche le dernier digest stocké par le script de fond
 * dans un iframe srcdoc. Rechargement mannel via le bouton. */

var frame = document.getElementById('view');

function hookMailLinks() {
  var doc = frame.contentDocument;
  if (!doc || doc.__digestHooked) return;
  doc.__digestHooked = true;
  doc.addEventListener('click', function (e) {
    var a = e.target && e.target.closest
      ? e.target.closest('a[data-msgid]') : null;
    if (!a) return;
    e.preventDefault();
    var id = parseInt(a.getAttribute('data-msgid'), 10);
    if (isNaN(id)) return;
    if (!browser.messageDisplay || !browser.messageDisplay.open) {
      console.error('[digest] messageDisplay.open indisponible');
      return;
    }
    browser.messageDisplay.open({ messageId: id, location: 'tab', active: true })
      .catch(function (err) {
        console.error('[digest] ouverture du message impossible', err);
        var hint = document.getElementById('hint');
        if (hint) {
          hint.textContent = 'Impossible d\'ouvrir le message : ' +
            ((err && err.message) || err);
        }
      });
  });
}

async function show() {
  var stored = await browser.storage.local.get('lastDigest');
  var html = stored.lastDigest;
  var empty = document.getElementById('empty');
  var hint = document.getElementById('hint');
  if (html) {
    frame.srcdoc = html;
    frame.style.display = '';
    empty.style.display = 'none';
    hint.textContent = 'Dernier digest en cache local.';
    hookMailLinks();
  } else {
    frame.style.display = 'none';
    empty.style.display = '';
    hint.textContent = '';
  }
}

frame.addEventListener('load', hookMailLinks);
document.getElementById('refresh').addEventListener('click', show);
show();
