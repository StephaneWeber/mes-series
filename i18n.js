// Langue de l'interface (anglais par défaut). Elle est lue au chargement :
// la changer recharge la page.
let saved = null;
try { saved = localStorage.getItem('lang'); } catch {}
export const lang = saved === 'fr' ? 'fr' : 'en';
export const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';
export const tr = (en, fr) => (lang === 'fr' ? fr : en);

export function setLang(value) {
  try { localStorage.setItem('lang', value); } catch {}
  location.reload();
}

// index.html est écrit en anglais ; le français est dans data-fr (contenu)
// et data-fr-title / -placeholder / -aria-label.
document.documentElement.lang = lang;
if (lang === 'fr') {
  for (const el of document.querySelectorAll('[data-fr]')) el.innerHTML = el.dataset.fr;
  for (const a of ['title', 'placeholder', 'aria-label']) {
    for (const el of document.querySelectorAll(`[data-fr-${a}]`)) el.setAttribute(a, el.getAttribute(`data-fr-${a}`));
  }
}
