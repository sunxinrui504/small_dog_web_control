const MAX_LINES = 400;

export function initLogPanel() {
  const toggle = document.getElementById('log-toggle');
  const body = document.getElementById('log-body');
  const chevron = document.getElementById('log-chevron');
  const list = document.getElementById('log-list');
  const count = document.getElementById('log-count');
  const clear = document.getElementById('log-clear');
  const autoscroll = document.getElementById('log-autoscroll');
  let total = 0;

  toggle.addEventListener('click', () => {
    const open = body.classList.toggle('hidden') === false;
    chevron.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (open && autoscroll.checked) list.scrollTop = list.scrollHeight;
  });

  clear.addEventListener('click', () => {
    list.innerHTML = '';
    total = 0;
    count.textContent = '0';
  });

  function append({ dir, text, time }) {
    total += 1;
    count.textContent = String(total);
    const line = document.createElement('div');
    line.className = `log-line ${dir}`;
    const t = new Date(time || Date.now());
    const ts = t.toTimeString().slice(0, 8) + '.' + String(t.getMilliseconds()).padStart(3, '0');
    line.innerHTML = `<span class="t">${ts}</span> ${escapeHtml(text)}`;
    list.appendChild(line);
    while (list.childElementCount > MAX_LINES) list.removeChild(list.firstChild);
    if (autoscroll.checked && !body.classList.contains('hidden')) list.scrollTop = list.scrollHeight;
  }

  return { append };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}